import type { AgentContext } from "@stash/schema";
import { createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BAND_MARGIN } from "@/agent-ui/dock/visibleBand";
import { __resetAgentStores } from "@/agent-ui/store";
import { MIN_FREE, RAIL_WIDTH, sidebarFit } from "@/canvas/layout";
import { estimateOf, json, mockFetch } from "../../agent/ui/helpers";
import { node, openMake, renderLayer } from "../../agent/ui/layer";
import { boardScene, dock, INSPECTOR, installGeometry, layerBox, PIN, pinDock, rail, removeGeometry, renderHost, selectByTestId, setWindow, settle, sidebar, storeSidebar } from "./harness";

const reader: { current: (() => AgentContext) | null } = { current: null };
vi.mock("@/maker/site/start", async (orig) => ({
  ...(await orig<typeof import("@/maker/site/start")>()),
  registerCanvasChat: (_id: string, read: () => AgentContext) => { reader.current = read; return () => {}; },
}));

const R = RAIL_WIDTH;
const WIDTH_KEY = "stash.tray.width";
const handle = () => screen.getByTestId("canvas-tray-resize");
const shownWidth = () => parseFloat(sidebar()!.style.width);
const snapshot = () => ({ fit: sidebar()?.dataset.fit ?? "closed", width: sidebar()?.style.width ?? "", dockHidden: dock().style.visibility === "hidden", sheetAttr: screen.getByTestId("canvas-host").hasAttribute("data-sheet-open"), left: sidebar()?.style.left ?? "" });

function visibleScreenX() {
  const v = reader.current!().visible;
  if (!v) return null;
  const [, x, , z] = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(screen.getByTestId("canvas-world").style.transform)!.map(Number) as [number, number, number, number];
  return { left: v.x * z + x, right: (v.x + v.width) * z + x };
}

describe("sidebarFit budget (pure)", () => {
  const TABLE: readonly [number, number, 360 | 640, "column" | "sheet", number, number][] = [
    [1440, 0, 360, "column", 360, 640], [1440, 0, 640, "column", 640, 640],
    [641, PIN, 360, "sheet", 641, 640], [800, PIN, 640, "sheet", 800, 640], [899, PIN, 360, "sheet", 899, 640],
    [900, PIN, 360, "column", 280, 280], [900, PIN, 640, "column", 280, 280], [1024, PIN, 360, "column", 360, 404], [1024, PIN, 640, "column", 404, 404],
    [641, INSPECTOR, 360, "sheet", 641, 640], [700, INSPECTOR, 360, "sheet", 700, 640],
    [800, INSPECTOR, 640, "column", 288, 288], [900, INSPECTOR, 360, "column", 360, 388], [900, INSPECTOR, 640, "column", 388, 388], [1024, INSPECTOR, 640, "column", 512, 512],
  ];

  it.each(TABLE)("%i px right=%i stored=%i -> %s (%i, max %i)", (w, right, width, mode, shown, max) => {
    const fit = sidebarFit({ viewport: w, right, width, open: true, narrow: false, min: 280 });
    expect(fit).toEqual({ mode, width: shown, reserve: mode === "column" ? shown : 0, max });
    if (mode === "column") expect(w - shown - right).toBeGreaterThanOrEqual(MIN_FREE);
  });

  it("closed takes nothing, under 640 is sheet, never returns overlay", () => {
    expect(sidebarFit({ viewport: 1440, right: 0, width: 360, open: false, narrow: false, min: 280 })).toEqual({ mode: "closed", width: 0, reserve: 0, max: 640 });
    expect(sidebarFit({ viewport: 390, right: 0, width: 360, open: true, narrow: true, min: 280 })).toEqual({ mode: "sheet", width: 390, reserve: 0, max: 640 });
    for (let w = 640; w <= 1440; w += 7)
      for (const right of [0, INSPECTOR, PIN]) expect(["column", "sheet"]).toContain(sidebarFit({ viewport: w, right, width: 640, open: true, narrow: false, min: 280 }).mode);
  });
});

describe("host width budget & resize", () => {
  beforeAll(installGeometry);
  afterAll(removeGeometry);
  beforeEach(() => {
    __resetAgentStores(); localStorage.clear(); reader.current = null;
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/generate/estimate": () => json({ estimate: estimateOf() }) });
    storeSidebar({ open: true, tab: "layers", pinned: true });
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); setWindow(1024, 768); });

  it("resizes via pointer & Home/End, separates preferred vs clamped width", async () => {
    renderHost(1440, createCanvasDoc());
    await waitFor(() => expect(shownWidth()).toBe(360));
    fireEvent.pointerDown(handle(), { button: 0, clientX: 360, pointerId: 1 });
    fireEvent.pointerMove(handle(), { clientX: 460, pointerId: 1 });
    fireEvent.pointerUp(handle(), { clientX: 460, pointerId: 1 });
    expect([shownWidth(), localStorage.getItem(WIDTH_KEY)]).toEqual([460, "460"]);
    fireEvent.keyDown(handle(), { key: "End" }); expect([shownWidth(), localStorage.getItem(WIDTH_KEY)]).toEqual([640, "640"]);
    fireEvent.keyDown(handle(), { key: "Home" }); expect(shownWidth()).toBe(280);
    fireEvent.pointerDown(handle(), { button: 0, clientX: 280, pointerId: 1 });
    fireEvent.pointerMove(handle(), { clientX: 500, pointerId: 1 });
    fireEvent.pointerUp(handle(), { clientX: 500, pointerId: 1 });
    expect([shownWidth(), localStorage.getItem(WIDTH_KEY)]).toEqual([500, "500"]);

    localStorage.setItem(WIDTH_KEY, "640"); cleanup();
    const h2 = renderHost(1440, createCanvasDoc());
    await waitFor(() => expect(shownWidth()).toBe(640));
    await h2.resize(760); expect([sidebar()!.dataset.fit, shownWidth()]).toEqual(["column", 760 - R - MIN_FREE]);
    fireEvent.keyDown(handle(), { key: "End" }); expect(shownWidth()).toBe(476);
    await h2.resize(1440); expect(shownWidth()).toBe(476);
    localStorage.setItem(WIDTH_KEY, "640"); cleanup();
    const h3 = renderHost(760, createCanvasDoc());
    await waitFor(() => expect(shownWidth()).toBe(476));
    await h3.resize(1440); expect(shownWidth()).toBe(640);
  });

  it.each([[641, 360], [800, 360], [900, 640], [1024, 640]] as const)("Inspector budget at %i px (stored %i)", async (w, width) => {
    localStorage.setItem(WIDTH_KEY, String(width));
    const want = sidebarFit({ viewport: w - R, right: INSPECTOR, width, open: true, narrow: false, min: 280 });
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    renderHost(w, doc, { chat: false });
    selectByTestId(`maker-frame-${frame}`);
    if (want.mode === "sheet") {
      await waitFor(() => expect(sidebar()).toBeNull());
      return expect(screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")).toBe(false);
    }
    const bar = await screen.findByTestId("canvas-sidebar");
    await waitFor(() => expect([bar.dataset.fit, bar.style.width]).toEqual([want.mode, `${want.width}px`]));
    expect([bar.style.left, w - R - want.reserve - INSPECTOR >= MIN_FREE, rail().contains(screen.getByTestId("canvas-toolbar"))]).toEqual([`${R}px`, true, true]);
  });

  it.each([660, 800, 963, 964, 1024])("pinned dock budget settles at %i px and keeps exposed band clear", async (w) => {
    const { doc, frame, text } = boardScene();
    const h = renderHost(1440, doc);
    await pinDock();
    await h.resize(w);
    const column = w - R - PIN - MIN_FREE >= 280;
    const reserve = column ? Math.min(360, w - R - PIN - MIN_FREE) : 0;
    const a = snapshot(); await settle(); const b = snapshot(); await settle();
    expect([snapshot(), b, a.fit, a.dockHidden, a.sheetAttr]).toEqual([a, a, column ? "column" : "sheet", !column, !column]);
    if (column) {
      expect([a.width, a.left]).toEqual([`${reserve}px`, `${R}px`]);
      const band = visibleScreenX()!;
      expect([band.left >= R + reserve + BAND_MARGIN - 1, band.right <= w - PIN - BAND_MARGIN + 1]).toEqual([true, true]);
    } else expect(visibleScreenX()).toBeNull();
    fireEvent.click(within(sidebar()!).getByTestId(`canvas-layer-row-${text}`));
    await settle();
    expect([!!sidebar(), dock().style.visibility !== "hidden"]).toEqual([column, true]);
    const box = layerBox(doc, frame, text);
    expect([box.left >= (column ? R + reserve : 0) - 1, box.right <= w - PIN + 1]).toEqual([true, true]);
  });

  it("resizes across threshold (964 <-> 963 <-> 660) and handles Inspector transitions at 700/900", async () => {
    const h = renderHost(1440, createCanvasDoc());
    await pinDock();
    for (const [w, mode] of [[964, "column"], [963, "sheet"], [660, "sheet"], [964, "column"], [963, "sheet"], [1024, "column"]] as const) {
      await h.resize(w);
      const a = snapshot(); await settle();
      expect([snapshot(), a.fit, a.dockHidden]).toEqual([a, mode, mode === "sheet"]);
    }
    cleanup();
    const s1 = boardScene();
    renderHost(700, s1.doc); await settle();
    expect(sidebar()!.dataset.fit).toBe("column");
    fireEvent.click(within(sidebar()!).getByTestId(`canvas-layer-row-${s1.text}`)); await settle();
    expect(sidebar()).toBeNull();
    const box = layerBox(s1.doc, s1.frame, s1.text);
    expect([box.left >= -1, box.right <= 700 - INSPECTOR + 1]).toEqual([true, true]);

    cleanup(); storeSidebar({ open: true, tab: "layers", pinned: true });
    const s2 = boardScene();
    renderHost(700, s2.doc); await settle();
    selectByTestId(`maker-frame-${s2.frame}`); await settle(); await settle();
    expect([sidebar(), screen.getByTestId("canvas-host").hasAttribute("data-sheet-open")]).toEqual([null, false]);

    cleanup(); storeSidebar({ open: true, tab: "layers", pinned: true });
    const s3 = boardScene();
    renderHost(900, s3.doc);
    selectByTestId(`maker-frame-${s3.frame}`); await settle();
    expect(snapshot()).toMatchObject({ fit: "column", width: `${900 - R - INSPECTOR - MIN_FREE}px`, sheetAttr: false });
  });

  it.each([964, 1024])("generation lands in exposed band at %i px column", async (w) => {
    const h = renderHost(1440, createCanvasDoc(), { generation: true });
    await pinDock(); await h.resize(w);
    const reserve = R + Math.min(360, w - R - PIN - MIN_FREE);
    fireEvent.click(within(dock()).getByTestId("agent-tools-toggle"));
    fireEvent.click(within(dock()).getByTestId("agent-image-toggle"));
    fireEvent.change(await within(dock()).findByTestId("prompt-input"), { target: { value: "a chair" } });
    fireEvent.click(within(dock()).getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    const call = (globalThis.fetch as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls.find(([u, i]) => String(u).startsWith("/api/generate/estimate") && i?.method === "POST")!;
    const canvas = (JSON.parse(String(call[1].body)) as { canvas: { x: number } }).canvas;
    const [, x, , z] = /translate\(([-\d.e]+)px, ([-\d.e]+)px\) scale\(([-\d.e]+)\)/.exec(screen.getByTestId("canvas-world").style.transform)!.map(Number) as [number, number, number, number];
    expect([canvas.x * z + x > reserve, canvas.x * z + x < w - PIN]).toEqual([true, true]);
  });
});

describe("placement & visible band clear left sidebar", () => {
  const [TRAY, W, H] = [360, 1024, 768];
  beforeEach(() => { __resetAgentStores(); reader.current = null; });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  const submitEstimate = async (btn: string, prompt: string) => {
    const f = mockFetch({ "POST /api/generate/estimate": () => json({ estimate: estimateOf({ sendsMedia: [] }) }) });
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: prompt } });
    fireEvent.click(screen.getByTestId(btn));
    await screen.findByTestId("estimate-confirm");
    return (f.find("POST", "/api/generate/estimate")[0]!.body as { canvas: { x: number; y: number } }).canvas;
  };

  it("remix, generation, and visible band avoid sidebar, pinned dock, and floating dock panel", async () => {
    const vp = { x: 0, y: 400, zoom: 0.2 };
    renderLayer({ nodes: [node("img", { left: 300, top: 0 })], selectedNodeIds: ["img"], viewport: vp, trayWidth: TRAY });
    openMake();
    const r1 = await submitEstimate("remix-button", "at dusk");
    expect([r1.x * vp.zoom + vp.x >= TRAY + BAND_MARGIN - 1, r1.x * vp.zoom + vp.x <= W, r1.y]).toEqual([true, true, 0]);
    cleanup();

    renderLayer({ nodes: [node("img", { left: 0, top: 0 })], selectedNodeIds: ["img"], viewport: { x: 640, y: 400, zoom: 1 }, trayWidth: TRAY });
    openMake();
    expect(await submitEstimate("remix-button", "at dusk")).toMatchObject({ x: 300, y: 0 });
    cleanup();

    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    const vp2 = { x: 10, y: 20, zoom: 0.5 };
    renderLayer({ viewport: vp2, trayWidth: TRAY });
    const v1 = reader.current!().visible!;
    expect([v1.x * vp2.zoom + vp2.x, (v1.x + v1.width) * vp2.zoom + vp2.x]).toEqual([TRAY + BAND_MARGIN, W - BAND_MARGIN]);
    cleanup();

    renderLayer({ viewport: { x: 0, y: 0, zoom: 1 }, trayWidth: TRAY });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-expand"));
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    fireEvent.click(screen.getByTestId("agent-tools-toggle"));
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    expect((await submitEstimate("prompt-generate", "a chair")).x).toBe(Math.round(TRAY + (W - 400 - TRAY) / 2));
    const v2 = reader.current!().visible!;
    expect([v2.x, v2.x + v2.width]).toEqual([TRAY + BAND_MARGIN, W - 400 - BAND_MARGIN]);
    cleanup();

    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer({ viewport: { x: 0, y: 0, zoom: 1 }, trayWidth: TRAY });
    openMake();
    const panel = await screen.findByTestId("agent-panel");
    const r = { left: 500, right: 900, top: 200, bottom: H - 20 };
    panel.getBoundingClientRect = () => ({ ...r, width: r.right - r.left, height: r.bottom - r.top, x: r.left, y: r.top, toJSON: () => ({}) }) as DOMRect;
    const at = await submitEstimate("prompt-generate", "a chair");
    expect([at.x >= TRAY, at.x < r.left || at.x > r.right || at.y < r.top]).toEqual([true, true]);
    const v3 = await act(async () => reader.current!().visible!);
    expect([v3.x >= TRAY, v3.x < r.right && r.left < v3.x + v3.width && v3.y < r.bottom && r.top < v3.y + v3.height]).toEqual([true, false]);
  });
});
