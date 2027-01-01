import { createCanvasDoc } from "@stash/doc";
import type { AgentContext } from "@stash/schema";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GenerationCard, Part } from "@/agent-ui/ChatPanel";
import { GenerationStatus } from "@/agent-ui/GenerationStatus";
import { openCanvasChat } from "@/agent-ui/dock/canvas-draft";
import { DOCK_INITIAL, dockReducer, focusTarget, isOpen, type DockEvent, type DockState } from "@/agent-ui/dock/useDockState";
import { __resetAgentStores } from "@/agent-ui/store";
import { toolSummaryText } from "@/agent-ui/thread";
import { addPick, clearPicks } from "@/maker/picks";
import { CONV, controlledBody, estimateOf, fixture, jobOf, json, mockFetch, ndjson } from "./helpers";
import { node, renderLayer } from "./layer";

const openDock = () => fireEvent.click(screen.getByTestId("agent-dock-toggle"));
const esc = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
const focused = () => (document.activeElement as HTMLElement | null)?.dataset.testid;
const send = (text: string) => {
  const box = screen.getByTestId("agent-composer");
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
};
const running = () => {
  const body = controlledBody();
  const f = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
  return { body, f };
};
const intentRoutes = () =>
  mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    "POST /api/agent/chat": () => ndjson(fixture("chat-run.ndjson")),
    "POST /api/generate/estimate": () => json({ estimate: estimateOf() }),
    "POST /api/generate": () => json({ job: jobOf() }, 202),
  });

beforeEach(() => __resetAgentStores());
afterEach(() => {
  clearPicks("main");
  cleanup();
  vi.unstubAllGlobals();
});

describe("dock state machine and focus targets", () => {
  const run = (events: DockEvent[], from: DockState = DOCK_INITIAL) => events.reduce(dockReducer, from);
  const at = (over: Partial<DockState>): DockState => ({ ...DOCK_INITIAL, ...over });

  it("handles open, send, Esc ladder, working/done capsules, pinned lock, outside click, collapse, and isOpen", () => {
    expect(run([{ type: "open" }]).view).toBe("focus");
    expect(run([{ type: "open", via: "key" }])).toMatchObject({ view: "focus", via: "key" });
    const s3 = run([{ type: "open" }, { type: "send" }]);
    expect(s3).toMatchObject({ view: "thread", busy: true });
    expect(dockReducer(s3, { type: "busy", busy: false })).toMatchObject({ view: "thread", busy: false });
    const s5 = run([{ type: "open" }, { type: "expand" }]);
    const s1 = dockReducer(s5, { type: "esc" });
    const s0 = dockReducer(s1, { type: "esc" });
    expect([s5.view, s1.view, s0.view]).toEqual(["thread", "focus", "rest"]);
    expect(dockReducer(s0, { type: "esc" })).toBe(s0);
    expect(dockReducer(s3, { type: "esc" })).toMatchObject({ view: "working", busy: true });
    expect(dockReducer(at({ view: "focus", busy: true }), { type: "esc" })).toMatchObject({ view: "working", busy: true });

    const s6 = at({ view: "working", busy: true });
    const done = dockReducer(s6, { type: "busy", busy: false });
    expect(done.view).toBe("done");
    expect(dockReducer(done, { type: "doneTimeout" }).view).toBe("rest");
    expect(dockReducer(s6, { type: "openThread" }).view).toBe("thread");
    expect(dockReducer(done, { type: "openThread" }).view).toBe("thread");
    expect(dockReducer(done, { type: "open" }).view).toBe("focus");
    expect(dockReducer(DOCK_INITIAL, { type: "busy", busy: true })).toMatchObject({ view: "working", busy: true });

    const s7 = run([{ type: "open" }, { type: "expand" }, { type: "pin" }]);
    for (const e of [{ type: "esc" }, { type: "outside", draftEmpty: true }, { type: "open" }, { type: "close" }, { type: "stop" }] as DockEvent[])
      expect(dockReducer(s7, e), e.type).toBe(s7);
    const collapsed = dockReducer(s7, { type: "collapse" });
    expect(collapsed).toMatchObject({ view: "focus", pinned: false });
    expect(dockReducer(collapsed, { type: "expand" })).toMatchObject({ view: "thread", pinned: true });
    expect(run([{ type: "send" }, { type: "collapse" }, { type: "busy", busy: false }, { type: "openThread" }], s7)).toMatchObject({ view: "thread", pinned: true });
    expect(dockReducer(dockReducer(s7, { type: "send" }), { type: "busy", busy: false })).toMatchObject({ pinned: true, busy: false });
    expect(dockReducer(s7, { type: "unpin" })).toMatchObject({ pinned: false, view: "thread" });
    expect(dockReducer(at({ pinned: true, view: "thread", busy: true }), { type: "stop" }).pinned).toBe(true);
    expect(dockReducer(s3, { type: "stop" })).toBe(s3);

    expect(dockReducer(at({ view: "focus" }), { type: "outside", draftEmpty: true }).view).toBe("rest");
    expect(dockReducer(at({ view: "focus" }), { type: "outside", draftEmpty: false }).view).toBe("focus");
    expect(dockReducer(at({ view: "thread", busy: true }), { type: "outside", draftEmpty: true }).view).toBe("working");
    expect(dockReducer(at({ view: "thread" }), { type: "collapse" }).view).toBe("focus");
    expect(dockReducer(at({ view: "thread", busy: true }), { type: "collapse" }).view).toBe("working");
    expect(["rest", "focus", "thread", "working", "done"].map((v) => isOpen(at({ view: v as DockState["view"] })))).toEqual([false, true, true, false, false]);
    expect(isOpen(at({ view: "rest", pinned: true }))).toBe(true);
  });

  it("maps transitions to focus targets", () => {
    const step = (s: DockState, e: DockEvent, hasOpen = true) => focusTarget(s, dockReducer(s, e), e, hasOpen);
    expect(step(at({ view: "thread", busy: true }), { type: "esc" })).toBe("open");
    expect(step(at({ view: "thread", busy: true }), { type: "esc" }, false)).toBe("stop");
    expect(step(at({ view: "focus" }), { type: "esc" })).toBe("capsule");
    expect(step(at({ view: "done" }), { type: "doneTimeout" })).toBe("capsule");
    expect(step(at({ view: "working", busy: true }), { type: "openThread" })).toBe("composer");
    expect(step(DOCK_INITIAL, { type: "open" })).toBe("composer");
    expect(step(at({ view: "thread" }), { type: "esc" })).toBe("composer");
    expect(step(at({ view: "working", busy: true }), { type: "busy", busy: false })).toBe("view");
    expect(step(at({ view: "thread", pinned: true }), { type: "esc" })).toBe("blur");
    expect(step(DOCK_INITIAL, { type: "esc" })).toBeNull();
  });
});

describe("canvas chat dock", () => {
  it("fetches nothing until opened, lists canvas conversations, labels controls, and accepts unsent script drafts", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () =>
        json({ conversations: [{ id: CONV, scope: "canvas:main", title: "Moodboard pass", createdAt: "2026-12-07T09:00:00Z", updatedAt: "2026-12-07T09:05:00Z" }] }),
    });
    renderLayer();
    expect(f.calls).toHaveLength(0);
    expect(screen.queryByTestId("agent-dock")).toBeNull();
    openDock();
    const dock = await screen.findByTestId("agent-dock");
    expect(dock.getAttribute("aria-label")).toBe("Agent chat");
    expect(f.calls[0]!.url).toBe("/api/agent/conversations?scope=canvas%3Amain");
    fireEvent.click(within(dock).getByTestId("agent-expand"));
    fireEvent.click(within(dock).getByTestId("agent-thread-title"));
    expect(await within(dock).findByText("Moodboard pass")).toBeTruthy();
    for (const b of dock.querySelectorAll("button, textarea, select, input")) {
      const name = b.getAttribute("aria-label") || b.textContent?.trim() || (b.id && dock.querySelector(`label[for="${b.id}"]`)?.textContent);
      expect(name, b.outerHTML.slice(0, 80)).toBeTruthy();
    }
    cleanup();
    __resetAgentStores();
    renderLayer();
    act(() => openCanvasChat("main", "draft"));
    expect(() => openCanvasChat("main", "other")).toThrow(/unsent/);
    expect((await screen.findByTestId("agent-composer") as HTMLTextAreaElement).value).toBe("draft");
  });

  it.each([0, 56])("streams deltas, tool summaries, cards, and send-time context with %ipx bottom inset", async (railHeight) => {
    const { body, f } = running();
    const nodes = [node("n1"), node("n2", { itemKind: "font-family" }), node("ph", { genStatus: "in_progress", itemId: "u_x" })];
    renderLayer({ nodes, selectedNodeIds: ["n1", "n2", "ph"], viewport: { x: 10, y: 20, zoom: 0.5 }, railHeight });
    openDock();
    await screen.findByTestId("agent-dock");
    send("What is selected?");
    const lines = fixture("chat-run.ndjson").trim().split("\n");
    await act(async () => { for (const l of lines.slice(0, 4)) body.push(l); });
    await waitFor(() => expect(screen.getByTestId("agent-answer").textContent).toBe("Looking at your selection."));
    expect(screen.getByTestId("agent-answer").dataset.open).toBe("true");
    expect(screen.getByTestId("agent-stop")).toBeTruthy();
    await act(async () => {
      for (const l of lines.slice(4)) body.push(l);
      body.close();
    });
    await waitFor(() => expect(screen.getByTestId("agent-turn-assistant").dataset.status).toBe("done"));
    expect(screen.getAllByTestId("agent-tool-line").map((l) => l.textContent)).toEqual([
      "Done: Read selection 2 nodes, 2 items",
      "Done: Search library 12 results",
      "Done: Remix image job started, placeholder placed",
    ]);
    expect(document.body.textContent).not.toContain("RAW_INPUT_MUST_NOT_SHOW");
    expect(document.body.textContent).not.toContain("{");
    expect(screen.getByTestId("agent-estimate-card").textContent).toContain("1 credit · 3 of 20 spent today");
    expect(within(screen.getByTestId("agent-estimate-card")).getByTestId("rights-chip").dataset.rights).toBe("educational");
    expect(screen.getByTestId("agent-generation-card").dataset.status).toBe("success");
    expect(screen.getByTestId("agent-generation-open").getAttribute("href")).toBe("/i/u_00112233445566778899aabbccddeeff");
    const answers = screen.getAllByTestId("agent-answer");
    expect(answers[1]!.textContent).toBe("Done: I remixed Blue hour at dusk.");
    expect(answers[1]!.querySelector("strong")?.textContent).toBe("Blue hour");
    expect(f.find("POST", "/api/agent/chat")[0]!.body).toEqual({
      scope: { type: "canvas", canvasId: "main" },
      message: "What is selected?",
      model: "claude-opus-5-6",
      autonomous: true,
      context: {
        surface: "canvas",
        selectedNodeIds: ["n1", "n2", "ph"],
        itemIds: ["item-n1", "item-n2"],
        viewport: { x: 10, y: 20, zoom: 0.5 },
        visible: { x: 28, y: 8, width: 1952, height: 1440 - railHeight / 0.5 },
      },
    });
  });

  it("Stop aborts the fetch and leaves the dock idle", async () => {
    const { body, f } = running();
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    send("Long task");
    await act(async () => body.push('{"type":"text_delta","text":"Working"}'));
    await screen.findByText("Working");
    fireEvent.click(screen.getByTestId("agent-stop"));
    await waitFor(() => expect(screen.queryByTestId("agent-stop")).toBeNull());
    expect(f.find("POST", "/api/agent/chat")[0]!.signal?.aborted).toBe(true);
    await waitFor(() => expect(body.cancelled).toBe(true));
    expect(screen.getByTestId("agent-turn-assistant").dataset.status).toBe("stopped");
    expect(screen.getByTestId("agent-turn-error").textContent).toBe("Stopped.");
    expect(screen.getByTestId("agent-send")).toBeTruthy();
  });

  it.each(["Stopped", "Reply failed"])("minimized capsule says %s and can reopen the thread", async (outcome) => {
    const { body } = running();
    renderLayer();
    openDock();
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.thread).toBe("empty"));
    send("Long task");
    await act(async () => body.push(JSON.stringify({ type: "start", conversationId: CONV, runId: "r_1", model: "claude-sonnet-5-6" })));
    fireEvent.click(await screen.findByTestId("agent-dock-close"));
    if (outcome === "Stopped") fireEvent.click(await screen.findByTestId("agent-stop"));
    else await act(async () => {
      body.push(JSON.stringify({ type: "error", code: "agent_error", message: "Agent exited." }));
      body.close();
    });
    const view = await screen.findByTestId("agent-view");
    expect(view.textContent).toBe(`${outcome} · View`);
    fireEvent.click(view);
    expect((await screen.findByTestId("agent-turn-error")).textContent).toBe(outcome === "Stopped" ? "Stopped." : "Agent exited.");
  });

  it("sends chosen model and conversationId without allowGeneration, and handles 501 quietly", async () => {
    const f = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(fixture("chat-error.ndjson")) });
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    expect(screen.queryByTestId("agent-allow-generation")).toBeNull();
    fireEvent.change(screen.getByTestId("agent-model"), { target: { value: "claude-sonnet-5-6" } });
    send("Make three variations");
    await waitFor(() => expect(screen.getByTestId("agent-turn-error").textContent).toBe("The agent took too long and was stopped."));
    send("Again");
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(2));
    const [first, second] = f.find("POST", "/api/agent/chat").map((c) => c.body as Record<string, unknown>);
    expect(first).toMatchObject({ model: "claude-sonnet-5-6" });
    expect(first).not.toHaveProperty("conversationId");
    expect(first).not.toHaveProperty("allowGeneration");
    expect(second).toMatchObject({ model: "claude-sonnet-5-6", conversationId: CONV });
    expect(second).not.toHaveProperty("allowGeneration");

    cleanup();
    __resetAgentStores();
    mockFetch({ "GET /api/agent/conversations": () => json({ error: "not implemented" }, 501), "POST /api/agent/chat": () => json({ error: "not implemented" }, 501) });
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    send("hello");
    await waitFor(() => expect(screen.getByTestId("agent-turn-error").textContent).toBe("The agent is not available yet."));
    fireEvent.click(screen.getByTestId("agent-history"));
    expect((await screen.findByTestId("agent-history-empty")).textContent).toBe("Chat history is not available yet.");
  });

  it("keeps the same focused control through Send, Stop and an empty draft, then handles Escape", async () => {
    const { body, f } = running();
    renderLayer();
    openDock();
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.thread).toBe("empty"));
    const input = screen.getByTestId("agent-composer") as HTMLTextAreaElement;
    expect(input.rows).toBe(1);
    fireEvent.change(input, { target: { value: "First line\nSecond line" } });
    expect(input.rows).toBe(2);
    const action = screen.getByRole("button", { name: "Send" });
    act(() => action.focus());
    fireEvent.click(action);
    expect(await screen.findByRole("button", { name: "Stop" })).toBe(action);
    expect(document.activeElement).toBe(action);
    expect(input.rows).toBe(1);
    await act(async () => {
      body.push(JSON.stringify({ type: "done", conversationId: CONV, answer: "Done" }));
      body.close();
    });
    expect(await screen.findByRole("button", { name: "Send" })).toBe(action);
    expect(document.activeElement).toBe(action);
    expect(action.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(action);
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(1);
    esc();
    expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("focus");
  });

  it("keeps a large transparent remove target over a small attachment icon", async () => {
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL() { return "blob:picture"; }
      static revokeObjectURL() {}
    });
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/attachments": () => json({ attachmentId: "pic" }), "DELETE /api/agent/attachments/pic": () => json({}) });
    renderLayer();
    openDock();
    fireEvent.change(await screen.findByTestId("agent-attachment-file"), { target: { files: [new File(["photo"], "photo.png", { type: "image/png" })] } });
    const remove = await screen.findByRole("button", { name: "Remove photo.png" });
    expect(remove.classList.contains("ui-lg")).toBe(true);
    expect(remove.classList.contains("bg-transparent")).toBe(true);
    expect(remove.classList.contains("[&>svg]:bg-surface")).toBe(true);
    fireEvent.click(remove);
    expect(screen.queryByRole("button", { name: "Remove photo.png" })).toBeNull();
  });

  it("restores a collapsed side pin at the bottom on a phone without offering a side pin", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    openDock();
    fireEvent.click(await screen.findByTestId("agent-expand"));
    fireEvent.click(await screen.findByRole("button", { name: "Pin to the side" }));
    fireEvent.click(screen.getByTestId("agent-dock-close"));
    vi.stubGlobal("innerWidth", 390);
    fireEvent(window, new Event("resize"));
    fireEvent.click(await screen.findByTestId("agent-expand"));
    const pin = await screen.findByRole("button", { name: "Unpin from the bottom" });
    expect(screen.getByTestId("agent-dock").dataset.dockEdge).toBe("bottom");
    fireEvent.click(screen.getByTestId("agent-more"));
    expect(screen.queryByTestId("agent-pin-other")).toBeNull();
    fireEvent.click(screen.getByTestId("agent-more"));
    fireEvent.click(pin);
    expect(screen.getByRole("button", { name: "Pin to the bottom" })).toBeTruthy();
    fireEvent.click(screen.getByTestId("agent-more"));
    expect(screen.queryByTestId("agent-pin-other")).toBeNull();
  });

  it("Esc ladder, working/done focus, Mod+. while pinned, and narrow resize unpin", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    await waitFor(() => expect(focused()).toBe("agent-composer"));
    fireEvent.click(screen.getByTestId("agent-expand"));
    await screen.findByTestId("agent-messages");
    esc();
    await waitFor(() => expect(screen.getByTestId("agent-pill").dataset.kind).toBe("composer"));
    await waitFor(() => expect(focused()).toBe("agent-composer"));
    esc();
    await waitFor(() => expect(screen.getByTestId("agent-pill").dataset.kind).toBe("capsule"));
    await waitFor(() => expect(focused()).toBe("agent-dock-toggle"));

    cleanup();
    __resetAgentStores();
    const { body, f } = running();
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    send("Long task");
    await act(async () => body.push('{"type":"text_delta","text":"Working"}'));
    await screen.findByText("Working");
    esc();
    expect((await screen.findByTestId("agent-working")).getAttribute("role")).toBe("status");
    expect((within(screen.getByTestId("agent-pill")).getByTestId("agent-stop") as HTMLButtonElement).disabled).toBe(false);
    expect(f.find("POST", "/api/agent/chat")[0]!.signal?.aborted).toBe(false);
    await waitFor(() => expect(focused()).toBe("agent-open"));
    await act(async () => {
      body.push(`{"type":"done","conversationId":"${CONV}","answer":"Working"}`);
      body.close();
    });
    await screen.findByTestId("agent-done");
    await waitFor(() => expect(focused()).toBe("agent-view"));
    fireEvent.click(screen.getByTestId("agent-view"));
    await screen.findByTestId("agent-messages");
    await waitFor(() => expect(focused()).toBe("agent-composer"));

    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    const run2 = running();
    send("Second task");
    await act(async () => run2.body.push('{"type":"text_delta","text":"Running"}'));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: ".", metaKey: true });
    await waitFor(() => expect(run2.f.find("POST", "/api/agent/chat")[0]!.signal?.aborted).toBe(true));
    expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true");
    screen.getByTestId("agent-composer").focus();
    esc();
    expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true");
    expect(focused()).not.toBe("agent-composer");

    const setWidth = (w: number) => act(() => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: w });
      window.dispatchEvent(new Event("resize"));
    });
    setWidth(390);
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBeUndefined());
    const handle = screen.getByTestId("agent-new-chat").closest(".touch-none") as HTMLElement | null;
    expect(handle?.className).toContain("select-none");
    expect(handle?.querySelector("input, textarea")).toBeNull();
    screen.getByTestId("agent-composer").focus();
    esc();
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.dockView).toBe("focus"));
    setWidth(1024);
    expect(screen.getByTestId("agent-dock").dataset.pinned).toBeUndefined();
  });

  it("context stub × omits the item and drops its tray pick so build_site builds without it", async () => {
    const { body, f } = running();
    addPick("main", { itemId: "item-a", role: "component" });
    renderLayer({ nodes: [node("a"), node("b")], selectedNodeIds: ["a", "b"] });
    openDock();
    await screen.findByTestId("agent-dock");
    expect(screen.getAllByTestId("agent-stub").map((s) => s.textContent)).toEqual(["Title a", "Title b"]);
    fireEvent.click(screen.getAllByTestId("agent-stub-remove")[0]!);
    await waitFor(() => expect(screen.getAllByTestId("agent-stub")).toHaveLength(1));
    send("Build a site");
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    const ctx = (f.find("POST", "/api/agent/chat")[0]!.body as { context: AgentContext }).context;
    expect(ctx.itemIds).toEqual(["item-b"]);
    expect(ctx.selectedNodeIds).toEqual(["b"]);
    expect(ctx.picks ?? []).toEqual([]);
    await act(async () => body.close());
    await waitFor(() => expect(screen.getAllByTestId("agent-stub")).toHaveLength(2));

    // Removing both stubs drops the remaining reference too so build_site builds cleanly with no references
    for (const btn of screen.getAllByTestId("agent-stub-remove")) fireEvent.click(btn);
    await waitFor(() => expect(screen.queryAllByTestId("agent-stub")).toHaveLength(0));
    const ctxEmpty: AgentContext = { ...ctx, itemIds: [], selectedNodeIds: [] };
    const { TOOL_HANDLERS, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
    const MAKE = "m_" + "a".repeat(32);
    const NOW = "2026-12-14T00:00:00.000Z";
    const page = { path: "index", title: "Home", file: "index.html" };
    const version = { rev: 1, kind: "build", createdAt: NOW, note: "Built 1 page", pages: [page], bytes: 10, fromRev: null, warnings: [], source: "spec" };
    const out = await TOOL_HANDLERS.build_site(
      {
        config: { api: "http://127.0.0.1:1/api", sync: "ws://127.0.0.1:1", agentName: "chat.c_test", scope: { type: "canvas", canvasId: "main" }, context: ctxEmpty, runId: "r_0123456789abcdef0123456789abcdef", allowGeneration: false, maxGenerations: 0, maxRemovals: 10, mode: "open" },
        api: async (path: string, init?: RequestInit) => {
          const m = init?.method ?? "GET";
          if (path.startsWith("/items/")) return Response.json({ item: { id: decodeURIComponent(path.slice(7)), kind: "image", title: "x", tags: [], colors: [] } });
          const reqBody = init?.body ? JSON.parse(String(init.body)) : null;
          if (m === "POST" && path === "/makes") return Response.json({ make: { id: MAKE, canvasId: "main", frameId: reqBody.frameId, makeType: "site", title: "Sample", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: NOW, updatedAt: NOW } }, { status: 201 });
          if (m === "POST" && path === `/makes/${MAKE}/site/build`) return Response.json({ state: { makeId: MAKE, title: "Sample", canvasId: "main", frameId: "f", rev: 1, pages: [page], versions: [version], spec: null, lastExport: null }, version });
          return Response.json({ error: "unexpected" }, { status: 500 });
        },
        canvas: createCanvasDoc(),
        budget: { generations: 0, removals: 0 },
      },
      { title: "Sample", pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<section><h1>Hi</h1></section>" }] }] },
    );
    expect(JSON.parse(String(out).slice(UNTRUSTED_PREFIX.length + 1)).rev).toBe(1);
  });
});

describe("dock intent, image control, and placeholder labels", () => {
  it.each([
    "design me a landing page for a coffee brand, to look at on a mobile phone.",
    "Okay, use the proper create more video, please.",
    "Make the mobile site now of the prompt you created.",
  ])("no mode switch: '%s' sends 1 chat request and 0 generate requests", async (text) => {
    const f = intentRoutes();
    renderLayer({ nodes: [node("img")], selectedNodeIds: ["img"] });
    openDock();
    await screen.findByTestId("agent-dock");
    expect(document.querySelector('[data-testid^="agent-mode-"]')).toBeNull();
    expect(screen.queryByRole("group", { name: "Mode" })).toBeNull();
    send(text);
    await waitFor(() => expect(f.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect((f.find("POST", "/api/agent/chat")[0]!.body as { message: string }).message).toBe(text);
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
    expect(f.find("POST", "/api/generate/estimate")).toHaveLength(0);
  });

  it("explicit image form estimates first, dedupes double-click Run, handles Esc/Cancel/reset safely", async () => {
    const f = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ credits: 3 }) }),
      "POST /api/generate": () => json({ job: jobOf({ credits: 3, canvasId: "main", nodeId: "n_ph", status: "success" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ status: "success" }) }),
    });
    renderLayer();
    openDock();
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-tools-toggle"));
    const toggle = screen.getByTestId("agent-image-toggle");
    expect(toggle.getAttribute("aria-label")).toBe("Make an image");
    fireEvent.click(toggle);
    const bar = screen.getByTestId("prompt-bar");
    expect(within(bar).queryByTestId("agent-composer")).toBeNull();
    const input = within(bar).getByTestId("prompt-input");
    fireEvent.change(input, { target: { value: "a red chair" } });
    // Cancel restores focus to prompt-input even after blur
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(input, { key: "Enter" });
    const cancel = await screen.findByTestId("estimate-cancel");
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(0);
    cancel.focus();
    fireEvent.click(cancel);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("prompt-input")));

    // Esc from morphed image input closes image form first, not the dock
    const promptInput = screen.getByTestId("prompt-input");
    promptInput.focus();
    fireEvent.keyDown(promptInput, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("prompt-bar")).toBeNull());
    expect(screen.getByTestId("agent-dock")).toBeTruthy();

    // Closing the dock resets an open image form (empty draft closes on outside click)
    fireEvent.click(screen.getByTestId("agent-tools-toggle"));
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "" } });
    fireEvent.pointerDown(document.body);
    await screen.findByTestId("agent-dock-toggle");
    openDock();
    await screen.findByTestId("agent-composer");
    expect(screen.queryByTestId("prompt-bar")).toBeNull();

    // Double-click Run posts once
    fireEvent.click(screen.getByTestId("agent-tools-toggle"));
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    const run = await screen.findByTestId("estimate-run");
    fireEvent.click(run);
    fireEvent.click(run);
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 40));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
    expect(f.find("POST", "/api/generate/estimate")[0]!.body).toMatchObject({ mode: "generate", prompt: "a red chair" });
  });

  it("wraps Tab inside the 390px sheet and its cost confirm", async () => {
    vi.stubGlobal("innerWidth", 390);
    intentRoutes();
    renderLayer();
    const toggle = screen.getByTestId("agent-dock-toggle");
    toggle.focus();
    fireEvent.click(toggle);
    const expand = await screen.findByTestId("agent-expand");
    expand.focus();
    fireEvent.click(expand);
    const sheet = await screen.findByRole("dialog", { name: "Agent chat" });
    const wrap = (root: HTMLElement) => {
      const controls = [...root.querySelectorAll<HTMLElement>('button:not([disabled]), textarea, select:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter((el) => !el.closest("[inert]"));
      controls.at(-1)!.focus();
      expect(fireEvent.keyDown(controls.at(-1)!, { key: "Tab" })).toBe(false);
      expect(document.activeElement).toBe(controls[0]);
      expect(fireEvent.keyDown(controls[0]!, { key: "Tab", shiftKey: true })).toBe(false);
      expect(document.activeElement).toBe(controls.at(-1));
    };
    wrap(sheet);
    fireEvent.click(screen.getByTestId("agent-tools-toggle"));
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    fireEvent.change(await screen.findByTestId("prompt-input"), { target: { value: "a red chair" } });
    const generate = screen.getByTestId("prompt-generate");
    generate.focus();
    fireEvent.click(generate);
    const confirm = await screen.findByTestId("estimate-confirm");
    await waitFor(() => expect(confirm.contains(document.activeElement)).toBe(true));
    wrap(confirm);
    fireEvent.click(screen.getByTestId("estimate-cancel"));
    expect(document.activeElement).toBe(generate);
    fireEvent.keyDown(generate, { key: "Escape" });
    fireEvent.click(screen.getByTestId("agent-dock-close"));
    const reopened = await screen.findByTestId("agent-expand");
    await waitFor(() => expect(document.activeElement).toBe(reopened));
    fireEvent.keyDown(reopened, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("agent-dock-toggle")));
  });

  it("supports dragging the top resize handle up to expand and down to collapse the floating chat", async () => {
    vi.stubGlobal("innerWidth", 1280);
    vi.stubGlobal("innerHeight", 900);
    intentRoutes();
    renderLayer();
    openDock();
    const handle = await screen.findByTestId("agent-resize-handle");
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientY: 700 });
    fireEvent.pointerMove(handle, { button: 0, pointerId: 1, clientY: 420 });
    fireEvent.pointerUp(handle, { button: 0, pointerId: 1, clientY: 420 });
    expect(screen.getByTestId("agent-dock").getAttribute("data-dock-view")).toBe("thread");
    const expandedHandle = screen.getByTestId("agent-resize-handle");
    fireEvent.pointerDown(expandedHandle, { button: 0, pointerId: 2, clientY: 320 });
    fireEvent.pointerMove(expandedHandle, { button: 0, pointerId: 2, clientY: 820 });
    fireEvent.pointerUp(expandedHandle, { button: 0, pointerId: 2, clientY: 820 });
    await waitFor(() => expect(screen.queryByTestId("agent-slot")).toBeNull());

    // Keyboard resize & collapse on the handle
    const kbHandle = screen.getByTestId("agent-resize-handle");
    expect([kbHandle.tabIndex, kbHandle.getAttribute("aria-valuenow")]).toEqual([0, "0"]);
    kbHandle.focus();
    fireEvent.keyDown(kbHandle, { key: "ArrowUp" });
    expect(screen.getByTestId("agent-dock").getAttribute("data-dock-view")).toBe("thread");
    const grown = Number(screen.getByTestId("agent-resize-handle").getAttribute("aria-valuenow"));
    expect(grown).toBeGreaterThan(0);
    fireEvent.keyDown(screen.getByTestId("agent-resize-handle"), { key: "ArrowUp" });
    expect(Number(screen.getByTestId("agent-resize-handle").getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(grown);
    fireEvent.keyDown(screen.getByTestId("agent-resize-handle"), { key: "End" });
    await waitFor(() => expect(screen.queryByTestId("agent-slot")).toBeNull());
  });

  it("labels mock placeholders, frame landing status, strips make ids, and enforces estimate Run contract", async () => {
    const job = jobOf({ provider: "higgsfield", canvasId: "main", frameId: "frame" });
    const { rerender } = render(<GenerationStatus flow={{ phase: "running", job }} where="canvas" onDismiss={() => {}} />);
    expect(screen.getByTestId("generation-status").textContent).toBe("Generating for the frame…");
    rerender(<GenerationStatus flow={{ phase: "done", job: { ...job, status: "success", landing: { placed: false, reason: "made, not placed: the frame changed" } } }} where="canvas" onDismiss={() => {}} />);
    expect(screen.getByTestId("generation-status").textContent).toContain("made, not placed: the frame changed");
    expect(screen.getByTestId("generation-open").getAttribute("href")).toBe(`/i/${job.itemId}`);
    rerender(<GenerationStatus flow={{ phase: "done", job: jobOf({ status: "success", provider: "mock" }) } as never} where="canvas" onDismiss={() => {}} onClearHeld={() => {}} />);
    expect(screen.getByTestId("generation-status").textContent).toContain("Placeholder");
    expect(screen.getByTestId("generation-status").textContent).not.toContain("Ready on the canvas");
    cleanup();

    const { rerender: reCard } = render(<GenerationCard job={jobOf({ status: "success", provider: "mock" })} />);
    expect(screen.getByTestId("agent-generation-card").dataset.placeholder).toBe("true");
    expect(screen.getByTestId("agent-generation-card").textContent).toContain("Placeholder");
    reCard(<GenerationCard job={jobOf({ status: "success", provider: "higgsfield" })} />);
    expect(screen.getByTestId("agent-generation-card").dataset.placeholder).toBe("false");
    expect(screen.getByTestId("agent-generation-card").textContent).not.toContain("Placeholder");
    for (const name of ["build_site", "edit_site", "rebuild_site_section"] as const)
      expect(toolSummaryText({ name, summary: "site rev 2, make m_0123abcd", error: null })).toBe("site rev 2");
    cleanup();

    const REQ = { mode: "generate" as const, prompt: "a blue lamp", sources: [], canvas: { canvasId: "main" } };
    const MEDIA = [{ itemId: "img_1", part: null, title: "Blue hour", rightsUse: "educational" as const, commercialUse: false }];
    const f = mockFetch({
      "POST /api/generate": () => json({ job: jobOf({ credits: 3, prompt: "a blue lamp" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ status: "success", prompt: "a blue lamp" }) }),
    });
    render(<Part part={{ kind: "estimate", callId: "call_1", estimate: estimateOf({ credits: 3, spentToday: 5, dailyCap: 20, sendsMedia: MEDIA }), request: REQ }} live />);
    const card = screen.getByTestId("agent-estimate-card");
    expect(card.textContent).toContain("mock · mock-image");
    expect(card.textContent).toContain("3 credits");
    expect(card.textContent).toContain("5 of 20 spent today, 15 left");
    expect(within(card).getByTestId("rights-chip").dataset.rights).toBe("educational");
    const run = within(card).getByTestId("agent-estimate-run");
    fireEvent.click(run);
    fireEvent.click(run);
    await waitFor(() => expect(within(card).getByTestId("agent-estimate-status").textContent).toMatch(/placeholder/i), { timeout: 4000 });
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
    expect(f.find("POST", "/api/generate")[0]!.body).toEqual({
      ...REQ, model: "mock-image", provider: "mock", maxCredits: 3,
      approved: { provider: "mock", model: "mock-image", resolution: null, quality: null, aspect: "1:1", sourceCount: 0, credits: 3 },
    });
    cleanup();
    render(<Part part={{ kind: "estimate", callId: "a", estimate: estimateOf({ allowed: false, reason: "over the cap" }), request: REQ }} live />);
    expect((screen.getByTestId("agent-estimate-run") as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    render(<Part part={{ kind: "estimate", callId: "b", estimate: estimateOf() }} live={false} />);
    expect(screen.queryByTestId("agent-estimate-run")).toBeNull();
  });
});
