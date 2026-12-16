/** Wave 1 design fixes (review: docs/qa/design-companion/wave1-neon-review.md). */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOSE, growLayout, slotMotion } from "@/agent-ui/dock/motion";
import { __resetAgentStores } from "@/agent-ui/store";
import { ResultCards } from "@/agent-ui/thread/index";
import { GeneratedBlock } from "@/genui";
import { WebRefGrid } from "@/maker/web-refs/WebRefGrid";
import { openMake, renderLayer } from "./layer";
import { controlledBody, estimateOf, json, mockFetch, ndjson } from "./helpers";

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("BLOCK 2: the panel grows and folds with the tray fixed at the bottom", () => {
  it("the thread slot tweens its real height (grow clock in, CLOSE out) and never scales", () => {
    const m = slotMotion(false, 44, 400);
    expect(m.initial).toEqual({ height: 44 });
    expect(m.animate).toEqual({ height: 400 });
    expect(m.exit).toEqual({ height: 0 });
    expect(m.transition).toEqual(growLayout(false));
    expect(m.exitTransition).toEqual(CLOSE);
    expect(JSON.stringify(m)).not.toMatch(/scale|"y"/);
  });

  it("under reduced motion the height jumps and only opacity fades, with no delay", () => {
    const m = slotMotion(true, 44, 400);
    expect(m.exit).toEqual({ opacity: 0 });
    expect(JSON.stringify(m.transition)).toContain('"height":{"duration":0}');
    expect(JSON.stringify([m.transition, m.exitTransition])).not.toContain("delay");
  });

  it("header and thread live in one slot above the tray; the floating panel has no fixed height", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    expect(screen.queryByTestId("agent-slot")).toBeNull();
    fireEvent.click(screen.getByTestId("agent-expand"));
    const slot = await screen.findByTestId("agent-slot");
    const panel = screen.getByTestId("agent-panel");
    expect(panel.classList.contains("bg-gray-950")).toBe(true);
    const tray = screen.getByTestId("agent-tray");
    expect(slot.querySelector("header")).toBeTruthy();
    expect(slot.contains(screen.getByTestId("agent-messages"))).toBe(true);
    expect(slot.contains(tray)).toBe(false);
    // The tray follows the slot in flow, so the panel bottom (and the tray) cannot move while the slot grows.
    expect(slot.compareDocumentPosition(tray) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel.style.height).toBe("");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("agent-slot")).toBeNull());
    expect(screen.getByTestId("agent-tray")).toBeTruthy();
  });
});

describe("BLOCK 6: the pill is never blank on a content swap", () => {
  it("the leaving content stays as an inert picture with no controls or test ids while the new content fades in", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-composer");
    fireEvent.keyDown(screen.getByTestId("agent-composer"), { key: "Escape" });
    await waitFor(() => expect(screen.getByTestId("agent-pill").dataset.kind).toBe("capsule"));
    const pill = screen.getByTestId("agent-pill");
    const leaving = pill.querySelector("[inert][aria-hidden]");
    expect(leaving).toBeTruthy();
    expect(leaving!.textContent!.trim().length).toBeGreaterThan(0);
    expect(leaving!.querySelector("button,textarea,input,select,a,[data-testid],[id]")).toBeNull();
    expect(screen.getAllByTestId("agent-dock-toggle")).toHaveLength(1);
    expect(screen.queryAllByTestId("agent-composer")).toHaveLength(0);
    await waitFor(() => expect(pill.querySelector("[inert][aria-hidden]")).toBeNull());
  });
});

describe("BLOCK 5: every button in result cards, WebRefGrid and generated panels has a 44px hit area at ≤640px", () => {
  // jsdom has no layout: check the ≤640px size classes; the browser measurement at 390 is in the QA notes.
  const touch = (el: Element) => /max-sm:(min-)?h-11|max-sm:size-11/.test(el.getAttribute("class") ?? "");
  const controls = (root: ParentNode) => [...root.querySelectorAll("button, a[href]")];

  it("result cards and their Place all / Save to board", () => {
    const item = { itemId: "i1", title: "One", cover: null };
    render(<ResultCards items={[item, { ...item, itemId: "i2" }]} reduced onPlace={() => {}} onOpen={() => {}} onSave={() => {}} onPlaceAll={() => {}} onSaveAll={() => {}} />);
    const all = controls(screen.getByTestId("agent-result-cards"));
    expect(all.length).toBe(8);
    expect(all.filter((b) => !touch(b)).map((b) => b.outerHTML.slice(0, 80))).toEqual([]);
  });

  it("WebRefGrid save, save all and open links", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      Response.json({
        id: "wr_0123456789abcdef", source: "awwwards", q: "q", used: "award sotd", createdAt: "2026-12-10T00:00:00.000Z", coverage: "exact",
        results: [{ index: 0, slug: "s", studio: null, awards: [], savedItemId: null, title: "A", tags: [], pageUrl: "https://a.test", liveUrl: "https://a.test", kind: "site" }],
      }),
    ));
    render(<QueryClientProvider client={new QueryClient()}><WebRefGrid setId="wr_0123456789abcdef" /></QueryClientProvider>);
    const grid = await screen.findByTestId("webref-grid");
    const all = controls(grid);
    expect(all.length).toBeGreaterThanOrEqual(2);
    expect(all.filter((b) => !touch(b)).map((b) => b.outerHTML.slice(0, 80))).toEqual([]);
  });

  it("generated palette and brief panels, and the Rebuild fallback", async () => {
    for (const source of ['root = Palette("Reef", ["#FF6655", "#113344"])', 'root = CampaignBrief("Reef")', 'root = Html("<img>")']) {
      const { container, unmount } = render(<GeneratedBlock libraryId="chat" version={1} source={source} />);
      await waitFor(() => expect(controls(container).length).toBeGreaterThan(0));
      expect(controls(container).filter((b) => !touch(b)).map((b) => b.outerHTML.slice(0, 80))).toEqual([]);
      unmount();
    }
  });
});

describe("BLOCK 3: the dock side of the Inspect swap", () => {
  it("reports pinned to the host and unpins and closes on closeRequest", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    const pins: boolean[] = [];
    const opens: boolean[] = [];
    const props = { onPinnedChange: (p: boolean) => pins.push(p), onOpenChange: (o: boolean) => opens.push(o) };
    const { rerender, client } = renderLayer({ ...props, closeRequest: 0 });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    fireEvent.click(await screen.findByTestId("agent-expand"));
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(pins.at(-1)).toBe(true));
    const { CanvasAgentLayer } = await import("@/agent-ui/CanvasAgentLayer");
    const { createCanvasDoc } = await import("@stash/doc");
    rerender(
      <QueryClientProvider client={client}>
        <CanvasAgentLayer canvasId="main" doc={createCanvasDoc()} selectedNodeIds={[]} nodes={[]} viewport={{ x: 640, y: 400, zoom: 1 }} {...props} closeRequest={1} />
      </QueryClientProvider>,
    );
    // The pinned column leaves on the same commit (no exit animation that would carry it across the canvas).
    await act(async () => {});
    expect(screen.queryByTestId("agent-messages")).toBeNull();
    await waitFor(() => expect(pins.at(-1)).toBe(false));
    await waitFor(() => expect(opens.at(-1)).toBe(false));
    await waitFor(() => expect(screen.getByTestId("agent-pill").dataset.kind).toBe("capsule"));
  });
});

describe("WARN 8: one focus ring, on the pill's own outline", () => {
  it("the rest toggle has an explicit full radius and no ring of its own; the pill rings when its main control has focus-visible", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    const toggle = await screen.findByTestId("agent-dock-toggle");
    expect(toggle.className).toContain("rounded-full");
    expect(toggle.className).not.toContain("rounded-[inherit]");
    expect(toggle.className).not.toMatch(/focus-visible:ring/);
    expect(toggle.hasAttribute("data-pill-ring")).toBe(true);
    expect(screen.getByTestId("agent-pill").className).toContain("has-[[data-pill-ring]:focus-visible]:ring-2");
  });

  it("the working Open and done View buttons hand their ring to the pill; Stop keeps its own outline", async () => {
    const { WorkingPill, DonePill } = await import("@/agent-ui/dock/WorkingPill");
    const activity = { verb: "Thinking", pattern: "think" as const, toolLine: "Search library · 3 of 3 items", steps: { done: 1, total: 2 }, placed: 0, placedIds: [] };
    render(
      <>
        <WorkingPill activity={activity} reduced narrow={false} onOpen={() => {}} onStop={() => {}} />
        <DonePill placed={2} narrow={false} onView={() => {}} />
      </>,
    );
    for (const id of ["agent-open", "agent-view"]) {
      const b = screen.getByTestId(id);
      expect(b.hasAttribute("data-pill-ring")).toBe(true);
      expect(b.className).not.toMatch(/focus-visible:ring/);
    }
    expect(screen.getByTestId("agent-stop").className).toContain("focus-visible:outline-2");
  });
});

describe("WARN 10: card and generate placements land clear of the open dock", () => {
  it("picks the centre of the largest free area beside or above the panel; the plain centre when the dock is closed", async () => {
    const { clearOfDock } = await import("@/agent-ui/CanvasAgentLayer");
    // 1440×900, the thread open: the panel covers x 500–940 from y 203 down.
    const panel = { top: 203, left: 500, right: 940, width: 440, height: 549 };
    const p = clearOfDock(1440, 900, panel);
    expect(p.x < panel.left || p.x > panel.right || p.y < panel.top).toBe(true);
    expect(p).toEqual({ x: 250, y: 450 });
    expect(clearOfDock(1440, 900, null)).toEqual({ x: 720, y: 450 });
    // A short panel (focus, S1) under the centre leaves the centre free.
    expect(clearOfDock(1440, 900, { top: 680, left: 500, right: 940, width: 440, height: 72 })).toEqual({ x: 720, y: 450 });
    // The 390 sheet covers the full width: the band above it.
    expect(clearOfDock(390, 844, { top: 300, left: 0, right: 390, width: 390, height: 544 })).toEqual({ x: 195, y: 150 });
  });
});

describe("WARN 16: the cost confirm takes the tray's width", () => {
  it("its slot is as wide as the composer tray and the confirm fills it", async () => {
    mockFetch({ "POST /api/generate/estimate": () => json({ estimate: estimateOf() }) });
    renderLayer();
    openMake();
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    const confirm = await screen.findByTestId("estimate-confirm");
    const slot = screen.getByTestId("agent-confirm-slot");
    expect(slot.contains(confirm)).toBe(true);
    expect(slot.style.width).toBe(screen.getByTestId("agent-pill").style.width);
    expect(slot.style.width).not.toBe("");
    expect(slot.className).toContain("[&>[data-testid=estimate-confirm]]:w-full");
  });
});

describe("NIT 18 and 19: header controls and one animated mark", () => {
  it("while a run streams in the open thread, the pill mark rests and only the activity row animates", async () => {
    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    const box = await screen.findByTestId("agent-composer");
    fireEvent.change(box, { target: { value: "Long task" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await act(async () => body.push('{"type":"text_delta","text":"Working"}'));
    const row = await screen.findByTestId("agent-activity");
    expect(within(row).getByTestId("agent-mark").dataset.pattern).not.toBe("idle");
    expect(within(screen.getByTestId("agent-pill")).getAllByTestId("agent-mark")[0]!.dataset.pattern).toBe("idle");
    // Collapsed to the working capsule, the pill's mark carries the activity again.
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await screen.findByTestId("agent-working");
    expect(within(screen.getByTestId("agent-pill")).getAllByTestId("agent-mark")[0]!.dataset.pattern).not.toBe("idle");
    await act(async () => body.close());
  });

  it("Connect agent is a 32px icon link like its neighbours", async () => {
    vi.stubEnv("NEXT_PUBLIC_STASH_ENABLE_BYOA", "1");
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-expand"));
    const link = await screen.findByTestId("agent-connect-own");
    expect(link.getAttribute("aria-label")).toBe("Connect your own agent");
    expect(link.textContent).toBe("");
    expect(link.className).toContain("size-8");
    expect(link.className).toContain(screen.getByTestId("agent-new-chat").className);
    vi.unstubAllEnvs();
  });
});

describe("NIT 20: the model picker and prompt starters read as controls", () => {
  it("the model select has a chevron and the starters are outlined pills", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-expand"));
    const model = await screen.findByTestId("agent-model");
    expect(model.parentElement!.querySelector('[data-testid="agent-model-chevron"]')).toBeTruthy();
    const starters = await screen.findAllByTestId("agent-suggestion");
    for (const b of starters) {
      expect(b.className).toMatch(/\brounded-full\b/);
      expect(b.className).toMatch(/\bborder-border\b/);
      expect(b.className).toContain("max-sm:min-h-11");
    }
  });
});
