import { createCanvasDoc, createFrame, getLivePanel, LOCAL } from "@stash/doc";
import type { ChatEvent, ToolResultItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityOf } from "@/agent-ui/ChatPanel";
import { clearOfDock, CanvasAgentLayer } from "@/agent-ui/CanvasAgentLayer";
import { dot } from "@/agent-ui/dock/MatrixMark";
import { shouldDismiss } from "@/agent-ui/dock/Sheet";
import { DonePill, WorkingPill } from "@/agent-ui/dock/WorkingPill";
import { CLOSE, cardMotion, growLayout, panelMotion, pinLayout, sheetMotion, shellLayout, slotMotion, stubMotion, swapMotion } from "@/agent-ui/dock/motion";
import { BAND_MARGIN, toolbarReserve, visibleBand } from "@/agent-ui/dock/visibleBand";
import { __resetAgentStores } from "@/agent-ui/store";
import type { Turn } from "@/agent-ui/thread";
import { ResultCards } from "@/agent-ui/thread/ResultCards";
import { CanvasHost } from "@/canvas/CanvasHost";
import { GeneratedBlock } from "@/genui";
import { pinGeneratedPanel } from "@/genui/canvas/pin";
import { ExportCard } from "@/maker/site/SiteSide";
import { WebRefGrid } from "@/maker/web-refs/WebRefGrid";
import { CONV, controlledBody, estimateOf, json, mockFetch, ndjson } from "./helpers";
import { openMake, renderLayer } from "./layer";

const nav = vi.hoisted(() => {
  let path = "/canvas/main";
  const subs = new Set<() => void>();
  return {
    get: () => path,
    set(p: string) { path = p; subs.forEach((f) => f()); },
    sub(f: () => void) { subs.add(f); return () => void subs.delete(f); },
  };
});
vi.mock("next/navigation", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useRouter: () => ({ push: (p: string) => nav.set(p), back: () => nav.set("/canvas/main") }),
    usePathname: () => useSyncExternalStore(nav.sub, nav.get, nav.get),
  };
});

const rect = (left: number, top: number, width: number, height: number) => () =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
const focused = () => (document.activeElement as HTMLElement | null)?.dataset.testid;

beforeEach(() => {
  __resetAgentStores();
  nav.set("/canvas/main");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  document.querySelectorAll("[data-fake]").forEach((e) => e.remove());
});

describe("motion, sheet dismiss, clearOfDock, visibleBand, and ExportCard", () => {
  const keys = (o: object | false) => (o ? Object.keys(o) : []);

  it("reduced motion is opacity-only with no delay; full motion keeps springs and slot height tweens", () => {
    for (const v of [panelMotion(true), panelMotion(true, "key"), sheetMotion(true), swapMotion(true), stubMotion(true, 4), cardMotion(true, 5)]) {
      expect(keys(v.initial)).toEqual(["opacity"]);
      expect(keys(v.animate)).toEqual(["opacity"]);
      expect(keys(v.exit)).toEqual(["opacity"]);
      expect(JSON.stringify([v.transition, v.exitTransition])).not.toContain("delay");
    }
    for (const t of [shellLayout(true), growLayout(true), pinLayout(true)]) expect(t).toEqual({ duration: 0 });
    expect(keys(panelMotion(false).initial)).toEqual(["opacity", "scale", "y"]);
    expect(JSON.stringify(stubMotion(false, 2).transition)).toContain("delay");
    for (const f of [0, 3, 7, 11]) expect(dot("think", 1, 1, f, true)).toBe(dot("think", 1, 1, 0, true));

    const slot = slotMotion(false, 44, 400);
    expect([slot.initial, slot.animate, slot.exit, slot.transition, slot.exitTransition]).toEqual([{ height: 44 }, { height: 400 }, { height: 0 }, growLayout(false), CLOSE]);
    expect(JSON.stringify(slot)).not.toMatch(/scale|"y"/);
    const reduced = slotMotion(true, 44, 400);
    expect(reduced.exit).toEqual({ opacity: 0 });
    expect(JSON.stringify(reduced.transition)).toContain('"height":{"duration":0}');
    expect(JSON.stringify([reduced.transition, reduced.exitTransition])).not.toContain("delay");
  });

  it("sheet dismiss, clearOfDock, visibleBand, toolbarReserve, and ExportCard", () => {
    expect([shouldDismiss(246, 600, 0, 0), shouldDismiss(100, 600, 0.2, 10), shouldDismiss(100, 600, 0.2, 200), shouldDismiss(100, 600, 0.05, 0)]).toEqual([true, true, false, false]);

    const panel = { top: 203, left: 500, right: 940, width: 440, height: 549 };
    expect(clearOfDock(1440, 900, panel)).toEqual({ x: 250, y: 450 });
    expect(clearOfDock(1440, 900, null)).toEqual({ x: 720, y: 450 });
    expect(clearOfDock(1440, 900, { top: 680, left: 500, right: 940, width: 440, height: 72 })).toEqual({ x: 720, y: 450 });
    expect(clearOfDock(390, 844, { top: 300, left: 0, right: 390, width: 390, height: 544 })).toEqual({ x: 195, y: 150 });

    const vp = { x: 0, y: 0, zoom: 1 };
    expect(visibleBand(vp, 1440, 900, null)).toEqual({ x: BAND_MARGIN, y: BAND_MARGIN, width: 1440 - 2 * BAND_MARGIN, height: 900 - 2 * BAND_MARGIN });
    const side = visibleBand(vp, 1440, 900, { left: 460, right: 980, top: 144, bottom: 816 })!;
    expect(side.x).toBe(BAND_MARGIN);
    expect(side.x + side.width).toBeLessThanOrEqual(460);
    expect(visibleBand(vp, 1440, 900, { left: 200, right: 1240, top: 600, bottom: 860 })!.y + visibleBand(vp, 1440, 900, { left: 200, right: 1240, top: 600, bottom: 860 })!.height).toBeLessThanOrEqual(600);
    expect(visibleBand({ x: -1000, y: 200, zoom: 2 }, 1000, 800, null)).toEqual({ x: (BAND_MARGIN + 1000) / 2, y: (BAND_MARGIN - 200) / 2, width: (1000 - 2 * BAND_MARGIN) / 2, height: (800 - 2 * BAND_MARGIN) / 2 });
    expect(visibleBand(vp, 1000, 800, { left: 1200, right: 1600, top: 0, bottom: 800 })!.width).toBe(1000 - 2 * BAND_MARGIN);
    expect(visibleBand(vp, 40, 40, null)).toBeNull();
    expect(visibleBand(vp, 1440, 900, null, 80)!.height).toBe(900 - 80 - 2 * BAND_MARGIN);
    expect(visibleBand(vp, 1440, 900, null, -40)!.height).toBe(900 - 2 * BAND_MARGIN);
    expect([toolbarReserve({ top: 828, height: 48 }, 900), toolbarReserve({ top: 0, height: 0 }, 844), toolbarReserve(null, 844), toolbarReserve({ top: 900, height: 48 }, 844)]).toEqual([72, 0, 0, 0]);

    const res = { rev: 3, folder: "/tmp/site", files: 12, bytes: 2_000_000 };
    const { rerender } = render(<ExportCard result={res} />);
    expect(screen.getByTestId("site-export-result").textContent).toContain("Exported version 3 · 12 files · 1.9 MB");
    expect(screen.getByTestId("site-export-result").textContent).not.toMatch(/web host/);
    rerender(<ExportCard result={res} scroll />);
    expect(screen.getByTestId("site-export-result").textContent).toMatch(/still frames.*web host/s);
  });
});

describe("dock layout, unpin, pill swap, touch targets, rings, and controls", () => {
  it("slot sits above tray, unpin commits pixel height without auto jump, and leaving snapshot is inert", async () => {
    vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    const toggle = await screen.findByTestId("agent-dock-toggle");
    expect(toggle.className).toContain("rounded-control");
    expect(toggle.className).not.toMatch(/rounded-\[inherit\]|focus-visible:ring/);
    expect(toggle.hasAttribute("data-pill-ring")).toBe(true);
    expect(screen.getByTestId("agent-pill").className).toContain("has-[[data-pill-ring]:focus-visible]:ring-2");

    fireEvent.click(toggle);
    await screen.findByTestId("agent-dock");
    expect(screen.queryByTestId("agent-slot")).toBeNull();
    fireEvent.click(screen.getByTestId("agent-expand"));
    const slot = await screen.findByTestId("agent-slot");
    const panel = screen.getByTestId("agent-panel");
    const tray = screen.getByTestId("agent-tray");
    expect(screen.getByTestId("agent-dock-stack").classList.contains("ui-dock")).toBe(true);
    expect(slot.querySelector("header")).toBeTruthy();
    for (const frame of [panel, slot]) {
      expect(frame.classList.contains("overflow-clip")).toBe(true);
      expect(frame.classList.contains("overflow-hidden")).toBe(false);
    }
    expect(screen.getByTestId("agent-messages").classList.contains("overflow-y-auto")).toBe(true);
    expect(slot.contains(screen.getByTestId("agent-messages"))).toBe(true);
    expect(slot.contains(tray)).toBe(false);
    expect(slot.compareDocumentPosition(tray) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel.style.height).toBe("");

    fireEvent.click(screen.getByTestId("agent-more"));
    const link = await screen.findByTestId("agent-connect-own");
    expect(link.textContent).toBe("Connect your own agent");
    expect(screen.getByTestId("agent-more-options").contains(link)).toBe(true);
    fireEvent.click(screen.getByTestId("agent-pin-other"));
    expect(screen.getByTestId("agent-dock").dataset.dockEdge).toBe("bottom");
    fireEvent.click(screen.getByTestId("agent-pin"));
    expect(screen.getByTestId("agent-pill").contains(screen.getByTestId("agent-model"))).toBe(true);
    expect(screen.getByTestId("agent-model-chevron")).toBeTruthy();
    expect((await screen.findAllByTestId("agent-suggestion")).length).toBeGreaterThan(0);

    // Pin -> Unpin sets pixel height synchronously in the same commit
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    expect(slot.style.height).not.toMatch(/px$/);
    const seen: string[] = [];
    const mo = new MutationObserver(() => seen.push(slot.style.height));
    mo.observe(slot, { attributes: true, attributeFilter: ["style"] });
    act(() => fireEvent.click(screen.getByTestId("agent-pin")));
    expect(screen.getByTestId("agent-dock").dataset.pinned).toBeUndefined();
    expect(slot.style.height).toMatch(/^\d+(\.\d+)?px$/);
    const final = slot.style.height;
    await new Promise((r) => setTimeout(r, 150));
    mo.disconnect();
    expect(slot.style.height).toBe(final);
    expect(seen.filter((h) => h === "auto")).toEqual([]);

    // Esc back to capsule shows non-empty inert snapshot while swapping
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("agent-slot")).toBeNull());
    fireEvent.keyDown(screen.getByTestId("agent-composer"), { key: "Escape" });
    await waitFor(() => expect(screen.getByTestId("agent-pill").dataset.kind).toBe("capsule"));
    const leaving = screen.getByTestId("agent-pill").querySelector("[inert][aria-hidden]");
    expect(leaving?.textContent?.trim().length).toBeGreaterThan(0);
    expect(leaving?.querySelector("button,textarea,input,select,a,[data-testid],[id]")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("agent-pill").querySelector("[inert][aria-hidden]")).toBeNull());
  });

  it("44px touch targets on ResultCards, WebRefGrid, and GeneratedBlock; arrow nav; WorkingPill/DonePill rings", async () => {
    const touch = (el: Element) => /max-sm:(min-)?h-11|max-sm:size-11/.test(el.getAttribute("class") ?? "");
    const controls = (root: ParentNode) => [...root.querySelectorAll("button, a[href]")];
    const onOpen = vi.fn();
    const items = ["a", "b", "c"].map((id) => ({ itemId: id, title: `T ${id}`, cover: "/media/x.png" }));
    render(<ResultCards items={items} reduced onPlace={() => {}} onOpen={onOpen} onSave={() => {}} onPlaceAll={() => {}} onSaveAll={() => {}} />);
    const cards = screen.getAllByTestId("agent-result-card");
    cards[0]!.focus();
    fireEvent.keyDown(cards[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(cards[1]);
    fireEvent.keyDown(cards[1]!, { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ itemId: "b" }));
    expect(controls(screen.getByTestId("agent-result-cards")).filter((b) => !touch(b))).toEqual([]);
    cleanup();

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ id: "wr_0123456789abcdef", source: "awwwards", q: "q", used: "award sotd", createdAt: "2026-12-10T00:00:00.000Z", coverage: "exact", results: [{ index: 0, slug: "s", studio: null, awards: [], savedItemId: null, title: "A", tags: [], pageUrl: "https://a.test", liveUrl: "https://a.test", kind: "site" }] })));
    render(<QueryClientProvider client={new QueryClient()}><WebRefGrid setId="wr_0123456789abcdef" /></QueryClientProvider>);
    expect(controls(await screen.findByTestId("webref-grid")).filter((b) => !touch(b))).toEqual([]);
    cleanup();

    for (const source of ['root = Palette("Reef", ["#FF6655", "#113344"])', 'root = CampaignBrief("Reef")', 'root = Html("<img>")']) {
      const { container, unmount } = render(<GeneratedBlock libraryId="chat" version={1} source={source} />);
      await waitFor(() => expect(controls(container).length).toBeGreaterThan(0));
      expect(controls(container).filter((b) => !touch(b))).toEqual([]);
      unmount();
    }

    const activity = { verb: "Thinking", pattern: "think" as const, toolLine: "Search library · 3 of 3 items", steps: { done: 1, total: 2 }, placed: 0, placedIds: [] };
    render(<><WorkingPill activity={activity} reduced narrow={false} onOpen={() => {}} onStop={() => {}} /><DonePill placed={2} narrow={false} onView={() => {}} /></>);
    for (const id of ["agent-open", "agent-view"]) {
      expect(screen.getByTestId(id).hasAttribute("data-pill-ring")).toBe(true);
      expect(screen.getByTestId(id).className).not.toMatch(/focus-visible:ring/);
    }
    expect(screen.getByTestId("agent-stop").className).toContain("focus-visible:outline-2");
  });

  it("closeRequest unpins and closes; confirm slot takes tray width; one animated mark during streaming", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/generate/estimate": () => json({ estimate: estimateOf() }) });
    const pins: boolean[] = [];
    const opens: boolean[] = [];
    const props = { onPinnedChange: (p: boolean) => pins.push(p), onOpenChange: (o: boolean) => opens.push(o) };
    const { rerender, client } = renderLayer({ ...props, closeRequest: 0 });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    fireEvent.click(await screen.findByTestId("agent-expand"));
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(pins.at(-1)).toBe(true));
    expect(screen.getByTestId("agent-composer").getAttribute("placeholder")).toBe("Ask the agent");
    rerender(<QueryClientProvider client={client}><CanvasAgentLayer canvasId="main" doc={createCanvasDoc()} selectedNodeIds={[]} nodes={[]} viewport={{ x: 640, y: 400, zoom: 1 }} {...props} closeRequest={1} /></QueryClientProvider>);
    await act(async () => {});
    expect(screen.queryByTestId("agent-messages")).toBeNull();
    await waitFor(() => expect([pins.at(-1), opens.at(-1)]).toEqual([false, false]));
    cleanup();
    __resetAgentStores();

    renderLayer();
    openMake();
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    const confirm = await screen.findByTestId("estimate-confirm");
    const cSlot = screen.getByTestId("agent-confirm-slot");
    expect(cSlot.contains(confirm)).toBe(true);
    expect(cSlot.style.width).toBe(screen.getByTestId("agent-pill").style.width);
    expect(cSlot.className).toContain("[&>[data-testid=estimate-confirm]]:w-full");
    cleanup();
    __resetAgentStores();

    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const box = await screen.findByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "Long task" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await act(async () => body.push('{"type":"text_delta","text":"Working"}'));
    expect(within(await screen.findByTestId("agent-activity")).getByTestId("agent-mark").dataset.pattern).not.toBe("idle");
    expect(within(screen.getByTestId("agent-pill")).queryByTestId("agent-mark")).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await screen.findByTestId("agent-working");
    expect(within(screen.getByTestId("agent-pill")).getAllByTestId("agent-mark")[0]!.dataset.pattern).not.toBe("idle");
    await act(async () => body.close());
  });
});

describe("done capsule View, scrim holes, pin framing, and item view transitions", () => {
  const tool = (callId: string, name: string, status: "ok" | "error", summary: string) => ({ kind: "tool" as const, callId, name, status, summary, error: null }) as const;

  it("activityOf reads structured and legacy placedIds, and done capsule View focuses/highlights placed nodes", async () => {
    const placedItem = (nodeId: string) => [{ itemId: `i_${nodeId}`, title: "Web page", cover: null, nodeIds: [nodeId] }];
    const structured = activityOf([{ id: "t1", role: "assistant", parts: [{ ...tool("a", "place_item", "ok", "placed"), items: placedItem("n_1") }, tool("b", "search_library", "ok", "3"), { ...tool("c", "place_item", "error", "failed"), items: placedItem("n_x") }, { ...tool("d", "place_item", "ok", "placed"), items: placedItem("n_2") }, tool("e", "place_item", "ok", "placed")] }] as unknown as Turn[]);
    expect([structured.placed, structured.placedIds]).toEqual([3, ["n_1", "n_2"]]);
    const legacy = activityOf([{ id: "t1", role: "assistant", parts: [tool("a", "place_item", "ok", "placed node n_1"), tool("c", "place_item", "error", "placed node n_x"), tool("d", "place_item", "ok", "placed node n_2"), tool("e", "place_item", "ok", "placed node ?")] }] as unknown as Turn[]);
    expect([legacy.placed, legacy.placedIds]).toEqual([3, ["n_1", "n_2"]]);

    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    const focusNodes = vi.fn();
    const highlightNodeIds = vi.fn();
    renderLayer({ focusNodes, highlightNodeIds });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const box = await screen.findByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "Place two" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await act(async () => {
      for (const [id, n] of [["call_1", "n_a"], ["call_2", "n_b"]]) {
        body.push(`{"type":"tool_call","callId":"${id}","name":"place_item","input":{}}`);
        body.push(`{"type":"tool_result","callId":"${id}","name":"place_item","ok":true,"summary":"placed","error":null,"items":[{"itemId":"i_${n}","title":"Ref ${n}","cover":null,"nodeIds":["${n}"]}]}`);
      }
    });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await screen.findByTestId("agent-working");
    await act(async () => {
      body.push(`{"type":"done","conversationId":"${CONV}","answer":"Placed"}`);
      body.close();
    });
    const view = await screen.findByTestId("agent-view");
    expect(view.getAttribute("aria-label")).toBe("2 placed. Show them on the canvas");
    fireEvent.click(view);
    expect(focusNodes).toHaveBeenCalledWith(["n_a", "n_b"]);
    expect(highlightNodeIds).toHaveBeenCalledWith(["n_a", "n_b"]);
    await waitFor(() => expect(focused()).toBe("agent-dock-toggle"));
  });

  it("scrim cuts holes for Inspector and pinned panel, and pinGeneratedPanel frames clear of chat panel", async () => {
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
    expect([...scrim.querySelectorAll("rect[data-hole]")].map((h) => ["x", "y", "width", "height"].map((a) => Number(h.getAttribute(a))))).toEqual([[1100, 12, 320, 700], [200, 500, 360, 300]]);
    expect(scrim.tagName.toLowerCase()).toBe("svg");
    expect(scrim.querySelector("rect[mask]")).toBeTruthy();
    cleanup();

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
    render(<QueryClientProvider client={new QueryClient()}><CanvasHost canvasId="t" doc={doc} viewportSize={{ width: 1440, height: 900 }} initialViewport={{ x: 720, y: 100, zoom: 1 }} /></QueryClientProvider>);
    let r: ReturnType<typeof pinGeneratedPanel> | undefined;
    act(() => void (r = pinGeneratedPanel({ libraryId: "chat", version: 1, source: 'root = Palette("Tidewater", ["#0B3D4F", "#F2E8D5", "#C2563A"])' })));
    const p = getLivePanel(doc, (r as { id: string }).id)!;
    const m = /translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)/.exec(screen.getByTestId("canvas-world").style.transform)!;
    expect((p.top + p.height / 2) * Number(m[3]) + Number(m[2])).toBeLessThanOrEqual(420);
  });

  it("item view collapses open or pinned dock, makes capsule inert, restores view and card focus, and keeps closed dock closed", async () => {
    const img = FIXTURES.image;
    const items: ToolResultItem[] = [{ itemId: img.id, title: "Blue hour", cover: null }];
    const call: ChatEvent = { type: "tool_call", callId: "k1", name: "search_library", input: { q: "blue" } };
    const result: ChatEvent = { type: "tool_result", callId: "k1", name: "search_library", ok: true, summary: "1 item", error: null, items };
    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    renderLayer();
    // Closed dock stays closed & capsule goes inert under /i/<id>
    const toggle = screen.getByTestId("agent-dock-toggle");
    act(() => nav.set(`/i/${encodeURIComponent(img.id)}`));
    expect(toggle.closest("[inert]")).not.toBeNull();
    act(() => nav.set("/canvas/main"));
    expect(screen.getByTestId("agent-dock-toggle").closest("[inert]")).toBeNull();
    expect(screen.queryByTestId("agent-dock")).toBeNull();

    // Open thread -> click result card Open -> returns to thread and focuses card
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const box = await screen.findByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "find blue" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await act(async () => {
      body.push(JSON.stringify(call));
      body.push(JSON.stringify(result));
      body.push(`{"type":"done","conversationId":"${CONV}","answer":"One."}`);
      body.close();
    });
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("thread"));
    const card = within(await screen.findByTestId("agent-result-cards")).getByTestId("agent-result-card");
    fireEvent.click(within(card).getByTestId("agent-result-open"));
    expect(nav.get()).toBe(`/i/${encodeURIComponent(img.id)}`);
    await waitFor(() => expect(screen.queryByTestId("agent-dock")).toBeNull());
    act(() => nav.set("/canvas/main"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("thread"));
    await waitFor(() => expect((document.activeElement as HTMLElement | null)?.dataset.itemId).toBe(img.id));

    // Pinned dock also steps aside and comes back pinned
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    act(() => nav.set(`/i/${encodeURIComponent(img.id)}`));
    await waitFor(() => expect(screen.queryByTestId("agent-dock")).toBeNull());
    act(() => nav.set("/canvas/main"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
  });
});
